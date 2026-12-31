/**
 * The inspector runs the delivery's tests in a checkout with no packages of its
 * own: it must lend it the ones of the repository, `client/` included, or every
 * client test that imports a package comes out red for no fault of the delivery.
 * Nor may a red come from the server's own environment, a turn host the checkout
 * was never built with, or a second run of what the CI already proved.
 *
 * @covers LAND-17, LAND-34
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SUITE_ROOTS } from "../../scripts/test-unit-shards";
import { runGit } from "../../scripts/lib/git/run-git";
import { readReviewCi } from "./review-ci-gate";
import { reviewScheduled, type InspectionReport, type ScheduledReviewCard, type ScheduledReviewDeps } from "./scheduled-review";
import { CI_UNIT_ROOTS, inspectDelivery } from "./scheduled-review-inspect";

const TEST_PATH = "client/src/lib/uses-dep.test.ts";
const DATA_DIR_PATH = "server/data-dir.test.ts";
const CAP_PATH = "server/cap.test.ts";
const HOST_PATH = "server/host.test.ts";
const RED_PATH = "server/red.test.ts";
/** What the server's own environment carries and a delivery's test must not see. */
const SERVER_ENV = { TOPICS_DATA_DIR: "/srv/topics", TOPICS_SUBAGENT_PARENT_CAP: "1", APP_DATA_DIR: "/srv/app" };

let root = "";
let repo = "";
let commit = "";
let previousWorktrees: string | undefined;

function write(path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

async function git(...args: string[]): Promise<string> {
  const run = await runGit(repo, args, { timeoutMs: 30_000 });
  if (run.code !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "review-inspect-"));
  repo = join(root, "repo");
  previousWorktrees = process.env.TOPICS_WORKTREES_DIR;
  process.env.TOPICS_WORKTREES_DIR = join(root, "worktrees");

  write(TEST_PATH, [
    `import { expect, test } from "bun:test";`,
    `import value from "only-in-client";`,
    `test("the client package resolves", () => expect(value).toBe(1));`,
    "",
  ].join("\n"));
  write("client/node_modules/only-in-client/package.json", `{"name":"only-in-client","main":"index.js"}`);
  write("client/node_modules/only-in-client/index.js", "module.exports = 1;\n");
  const fixture = (path: string, body: string) => write(path, `import { expect, test } from "bun:test";\n${body}\n`);
  // The precedence of `resolveStateDir`: TOPICS_DATA_DIR beats the DATA_DIR the test chose.
  fixture(DATA_DIR_PATH, `test("its own data dir", () => { process.env.DATA_DIR = "/tmp/mine"; expect(process.env.TOPICS_DATA_DIR || process.env.DATA_DIR).toBe("/tmp/mine"); expect(process.env.APP_DATA_DIR).toBeUndefined(); });`);
  fixture(CAP_PATH, `test("no cap of the server", () => expect(process.env.TOPICS_SUBAGENT_PARENT_CAP).toBeUndefined());`);
  // Both ways the suite reaches the host: the variable and the build path inside the tree.
  fixture(HOST_PATH, [
    `import { existsSync } from "node:fs";`,
    `test("the turn host is there", () => {`,
    `  expect(existsSync(process.env.TOPICS_TURN_HOST_BIN ?? "")).toBe(true);`,
    `  expect(existsSync(import.meta.dir + "/../native/turn-host/target/release/turn-host${process.platform === "win32" ? ".exe" : ""}")).toBe(true);`,
    `});`,
  ].join("\n"));
  fixture(RED_PATH, `test("broken", () => expect(1).toBe(2));`);
  write("native/turn-host/Cargo.toml", "[package]\n");
  write("fake-turn-host", "");
  write(".gitignore", "node_modules\nfake-turn-host\n");
  await git("init", "--quiet");
  await git("add", "-A");
  await git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "fixture");
  commit = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/remotes/origin/main", commit);
});

afterAll(() => {
  if (previousWorktrees === undefined) delete process.env.TOPICS_WORKTREES_DIR;
  else process.env.TOPICS_WORKTREES_DIR = previousWorktrees;
  rmSync(root, { recursive: true, force: true });
});

describe("inspectDelivery", () => {
  test("a client test that imports a client package is green, and the repository keeps its packages", async () => {
    const report = await inspectDelivery(repo, "abcdef12-0000", commit, [TEST_PATH]);

    expect(report).toEqual({ kind: "green", tested: [TEST_PATH] });
    expect(existsSync(join(repo, "client/node_modules/only-in-client/index.js"))).toBe(true);
  });
});

/** One pass of the scheduled review over the real inspector: what it decided and every send-back. */
async function passWith(inspect: ScheduledReviewDeps["inspect"]): Promise<{ outcome: string; bounces: string[] }> {
  const bounces: string[] = [];
  const card: ScheduledReviewCard = {
    id: "abcdef12-0000", projectId: "p", status: "review", deliveryBranch: "b", deliveryCommit: commit,
    checksState: "pass", checksCommit: commit, lastPassAt: null, reviewAt: null,
  };
  const outcome = await reviewScheduled(card, {
    files: async () => [RED_PATH],
    personPaths: () => [],
    inspect,
    falseMainClaims: async () => [],
    onMain: async () => false,
    outsideMain: async () => null,
    bouncedBefore: () => null,
    sense: async () => ({ kind: "ok", note: "" }),
    turnIsLive: () => false,
    bounce: (_c, why) => { bounces.push(why); return true; },
    answer: () => false,
    clear: () => {},
    land: async () => true,
    close: () => false,
    stamp: () => {},
  });
  return { outcome, bounces };
}

describe("inspectDelivery: a red of the environment is not a red of the delivery", () => {
  const run = (path: string, options: Parameters<typeof inspectDelivery>[4] = {}): Promise<InspectionReport> =>
    inspectDelivery(repo, "abcdef12-0000", commit, [path], { turnHosts: [join(repo, "fake-turn-host")], ...options });

  async function underServerEnv(path: string): Promise<InspectionReport> {
    const saved = Object.keys(SERVER_ENV).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, SERVER_ENV);
    try { return await run(path); }
    finally {
      for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }

  test("a file that sets only DATA_DIR passes, whatever data folder the server has", async () => {
    expect(await underServerEnv(DATA_DIR_PATH)).toEqual({ kind: "green", tested: [DATA_DIR_PATH] });
  });

  test("a subagent cap of the server does not reach the test", async () => {
    expect(await underServerEnv(CAP_PATH)).toEqual({ kind: "green", tested: [CAP_PATH] });
  });

  test("the machine's turn host is lent to the checkout", async () => {
    expect(await run(HOST_PATH)).toEqual({ kind: "green", tested: [HOST_PATH] });
  });

  test("with no turn host a red is not measured, and the card is not sent back", async () => {
    const pass = await passWith((_c, files) => inspectDelivery(repo, "abcdef12-0000", commit, files, { turnHosts: [] }));
    expect(pass).toEqual({ outcome: "unmeasured", bounces: [] });
  });

  test("a real red still sends the card back", async () => {
    const pass = await passWith((_c, files) => run(files[0]!));
    expect(pass.outcome).toBe("bounced");
    expect(pass.bounces[0]).toContain(`${RED_PATH} (test: broken)`);
  });

  test("a file the CI ran green on this commit is not run again", async () => {
    // Red if it ran: green can only come from the CI's verdict.
    expect(await run(RED_PATH, { unitRanInCi: true })).toEqual({ kind: "green", tested: [RED_PATH] });
  });

  test("the roots taken as run by the CI are the unit suite's", () => {
    expect(CI_UNIT_ROOTS).toEqual([...SUITE_ROOTS]);
  });
});

describe("readReviewCi: what proves the unit suite ran", () => {
  const read = (checks: Array<[string, string]>, head = "a".repeat(40)) => readReviewCi({
    repo: "/r", branch: "b", commit: "a".repeat(40), since: new Date().toISOString(), now: Date.now(),
    run: async () => ({ code: 0, out: JSON.stringify({ state: "OPEN", headRefOid: head, statusCheckRollup: checks.map(([name, conclusion]) => ({ name, status: "COMPLETED", conclusion })) }) }),
  });

  test("the unit job and the verdict, both green on the delivered commit", async () => {
    expect(await read([["pr-unit", "SUCCESS"], ["verdict", "SUCCESS"]])).toEqual({ kind: "go", unitRan: true });
  });

  test("a skipped unit job, a missing verdict or another repository's checks prove nothing", async () => {
    expect(await read([["pr-unit", "SKIPPED"], ["verdict", "SUCCESS"]])).toEqual({ kind: "go" });
    expect(await read([["pr-unit", "SUCCESS"]])).toEqual({ kind: "go" });
    expect(await read([["lint", "SUCCESS"]])).toEqual({ kind: "go" });
  });

  test("green checks of another head say nothing", async () => {
    expect((await read([["pr-unit", "SUCCESS"], ["verdict", "SUCCESS"]], "b".repeat(40))).kind).toBe("waiting");
  });
});
