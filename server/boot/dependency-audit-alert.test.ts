/**
 * The daily dependency audit turns into a card: a red run opens one, a green run closes it.
 *
 * @covers SEC-01
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { projectIdForPath } from "../../shared/board-base";
import { createTaskService } from "../services/tasks";
import { freshDb, PID } from "../services/tasks-test-db";
import { CHANNELS_CI_FILE, CHANNELS_CI_TOPIC, createDependencyAuditRound, createLatestRun, parseGithubRepo, resolveAlertProject, pickVerdictRun, type AuditRun, type AuditSource } from "./dependency-audit-alert";

function setup(projectId: string | null) {
  const db = freshDb();
  db.run("INSERT INTO projects (id) VALUES (?)", [PID]);
  let run: AuditRun | null = null;
  const svc = createTaskService(db);
  const round = createDependencyAuditRound({
    db, svc, broadcast: () => {}, projectId: () => projectId, latestRun: async () => run,
  });
  const cards = () => db.query("SELECT id, text, status FROM tasks WHERE claude_task_id LIKE 'security:dependency-audit%'").all() as Array<{ id: string; text: string; status: string }>;
  const tick = () => round();
  return { db, svc, tick, cards, set: (r: AuditRun | null) => { run = r; } };
}
const red: AuditRun = { id: 1, conclusion: "failure", url: "https://github.com/x/y/actions/runs/1" };
const green: AuditRun = { id: 2, conclusion: "success", url: "https://github.com/x/y/actions/runs/2" };

test("a red run opens one card, the next round adds none, green closes it", async () => {
  const { tick, cards, set } = setup(PID);
  set(red);
  await tick();
  await tick();
  expect(cards().map((c) => c.status)).toEqual(["review"]);
  set(green);
  await tick();
  expect(cards().map((c) => c.status)).toEqual(["done"]);
  await tick();
  expect(cards()).toHaveLength(1);
});

test("a card closed by hand does not come back for the same red run, a new red run opens one", async () => {
  const { tick, cards, svc, set } = setup(PID);
  set(red);
  await tick();
  svc.update({ taskId: cards()[0]!.id, actor: "human", by: "system", projectId: PID, patch: { status: "done" } });
  await tick();
  await tick();
  expect(cards().map((c) => c.status)).toEqual(["done"]);
  set({ ...red, id: 3 });
  await tick();
  expect(cards().map((c) => c.status).sort()).toEqual(["done", "review"]);
});

test("an open card absorbs a new red run: still one card until green", async () => {
  const { tick, cards, set } = setup(PID);
  set(red);
  await tick();
  set({ ...red, id: 3 });
  await tick();
  expect(cards().map((c) => c.status)).toEqual(["review"]);
});

test("a run that never started opens a card that says so", async () => {
  const { tick, cards, set } = setup(PID);
  set({ id: 4, conclusion: "startup_failure", url: "u" });
  await tick();
  expect(cards()[0]!.text).toContain("did not run");
});

test("no reading or no board changes nothing", async () => {
  const a = setup(PID);
  a.set(null);
  await a.tick();
  expect(a.cards()).toEqual([]);
  const b = setup(null);
  b.set(red);
  await b.tick();
  expect(b.cards()).toEqual([]);
});

test("the repo comes out of a github remote", () => {
  expect(parseGithubRepo("git@github.com:o/r.git")).toBe("o/r");
  expect(parseGithubRepo("https://github.com/o/r")).toBe("o/r");
  expect(parseGithubRepo("https://example.com/o/r.git")).toBeNull();
});

test("the channels CI is watched by the same round: red on main opens its own card, green closes it, the audit card is separate", async () => {
  const db = freshDb();
  db.run("INSERT INTO projects (id) VALUES (?)", [PID]);
  const svc = createTaskService(db);
  let run: AuditRun | null = { id: 7, conclusion: "failure", url: "https://github.com/x/y/actions/runs/7" };
  const round = createDependencyAuditRound({
    db, svc, broadcast: () => {}, projectId: () => PID, latestRun: async () => run, topic: CHANNELS_CI_TOPIC,
  });
  const cards = () => db.query("SELECT text, status FROM tasks WHERE claude_task_id LIKE 'security:channels-ci%'").all() as Array<{ text: string; status: string }>;
  await round();
  await round();
  expect(cards()).toEqual([{ text: "Channels CI is red on main", status: "review" }]);
  run = { id: 8, conclusion: "success", url: "https://github.com/x/y/actions/runs/8" };
  await round();
  expect(cards().map((c) => c.status)).toEqual(["done"]);
  expect(db.query("SELECT 1 FROM tasks WHERE claude_task_id LIKE 'security:dependency-audit%'").all()).toHaveLength(0);
});

test("a cancelled or skipped run is no verdict: the run before it still stands", () => {
  const runs = [
    { id: 3, conclusion: "cancelled", html_url: "u3" },
    { id: 2, conclusion: "skipped", html_url: "u2" },
    { id: 1, conclusion: "failure", html_url: "u1" },
  ];
  expect(pickVerdictRun(runs)).toEqual({ id: 1, conclusion: "failure", url: "u1" });
  expect(pickVerdictRun(runs.slice(0, 2))).toBeNull();
});

test("the board setting may be the board id or the project id: cards land on the board id of the project path", async () => {
  const db = freshDb();
  db.run("INSERT INTO projects (id, path) VALUES (?, ?)", [PID, "/work/topics-app"]);
  const board = projectIdForPath("/work/topics-app");
  for (const ref of [board, PID]) {
    const round = createDependencyAuditRound({
      db, svc: createTaskService(db), broadcast: () => {}, projectId: () => ref, latestRun: async () => red, topic: CHANNELS_CI_TOPIC,
    });
    await round();
  }
  expect(db.query("SELECT project_id FROM tasks WHERE claude_task_id LIKE 'security:channels-ci%'").all()).toEqual([{ project_id: board }]);
});

test("the channels read goes to channels.yml on main, in the repo of the board's project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "channels-ci-"));
  try {
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", CHANNELS_CI_FILE), "name: x\n");
    execFileSync("git", ["-C", dir, "init", "-q"], { env: gitEnv() });
    execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/o/r.git"], { env: gitEnv() });
    const db = freshDb();
    db.run("INSERT INTO projects (id, path, slug) VALUES (?, ?, 'b-1')", [PID, dir]);
    const boardRef = projectIdForPath(dir);
    const seen: AuditSource[] = [];
    const got = await createLatestRun(db, () => boardRef, CHANNELS_CI_FILE, { branch: "main" }, async (s) => { seen.push(s); return red; })();
    expect(got).toEqual(red);
    expect(seen).toEqual([{ repo: "o/r", workflow: CHANNELS_CI_FILE, branch: "main" }]);
    expect(await createLatestRun(db, () => null, CHANNELS_CI_FILE, { branch: "main" }, async () => red)()).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the board id setting resolves to the project path and the card lands on the board id; an unknown ref resolves to nothing", () => {
  const db = freshDb();
  db.run("INSERT INTO projects (id, path, slug) VALUES (?, ?, 'topics-app')", [PID, "/work/topics-app"]);
  const board = projectIdForPath("/work/topics-app");
  expect(resolveAlertProject(db, board)).toEqual({ id: board, path: "/work/topics-app" });
  expect(resolveAlertProject(db, PID)).toEqual({ id: board, path: "/work/topics-app" });
  expect(resolveAlertProject(db, "topics-app")).toBeNull();
  expect(resolveAlertProject(db, null)).toBeNull();
});

test("a red run on main is a row of «Ti aspetta» and the green run takes it away", async () => {
  const { collectNeedsYou } = await import("../attention/needs-you");
  const db = freshDb();
  db.run("INSERT INTO projects (id) VALUES (?)", [PID]);
  const svc = createTaskService(db);
  let run: AuditRun | null = { id: 21, conclusion: "failure", url: "https://github.com/x/y/actions/runs/21" };
  const round = createDependencyAuditRound({
    db, svc, broadcast: () => {}, projectId: () => PID, latestRun: async () => run, topic: CHANNELS_CI_TOPIC,
  });
  // The same walk as `needsYouList` in routers-first: every open card with a `waitOnPerson`.
  const rows = () => {
    const cards = (["review", "backlog", "todo", "in_progress"] as const).flatMap((status) =>
      svc.list({ scope: "all", status }).filter((t) => t.waitOnPerson).map((t) => ({ id: t.id, text: t.text, waitOnPerson: t.waitOnPerson, humanAskClass: t.humanAskClass ?? null })));
    return collectNeedsYou({ cards, entries: [], snapshots: [] });
  };
  await round();
  expect(rows().map((r) => r.title)).toEqual(["Channels CI is red on main"]);
  run = { id: 22, conclusion: "success", url: "https://github.com/x/y/actions/runs/22" };
  await round();
  expect(rows()).toEqual([]);
});
