/**
 * EVERY ROAD THAT ARCHIVES A CHAT DOES THE SAME THINGS.
 *
 * Four times a new archive step reached one road and not the others (bulk
 * archive in August left 28 live sessions). The same chat is prepared once per
 * road, archived through the real route or function, and every effect is read
 * back: the list below is what "archived" means. A step a road skips on purpose
 * goes in `DELIBERATE`, with its reason.
 *
 * The Rust twin is `native/server-app/src/wire/archive_roads_tests.rs`.
 *
 * @covers TOPIC-ARCHIVE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTestDataDir, createTestAppContext, setupTestDataDir, testTmpDir } from "../../tests/integration/helpers";
import { gitIsolationEnv } from "../../tests/setup/git-isolation";
import { topicSubject } from "../../shared/attention";
import { getAttention, resetAttentionStore, configureAttentionStore, turnEnded, turnStarted } from "../attention/store";
import { beginAsk, hasPendingAsk } from "../lib/ask-user-bridge";
import { recordProcesses, startedOf } from "../lib/chat-processes";
import { closeAskedTurn } from "../lib/close-asked-turn";
import { configureSessionParkingForTracker } from "../lib/session-parking";
import { onChatArchived } from "../services/card-close";
import { captureTurnCheckpoint, listTurnCheckpoints } from "../services/turn-checkpoints";
import type { AppContext, RouteHandler, Topic } from "../types";

const ROOT = testTmpDir("archive-roads");
const ROADS = ["delete", "bulk", "reap"] as const;
type Road = (typeof ROADS)[number];

/** The reason each road writes on the retirement row: the only wanted difference. */
const REASON: Record<Road, string> = { delete: "archive", bulk: "bulk-archive", reap: "attempt-reap" };
/** Effects a road leaves out on purpose: `{ effect: why }`. */
const DELIBERATE: Record<Road, Partial<Record<keyof Effects, string>>> = { delete: {}, bulk: {}, reap: {} };

interface Effects {
  archived: boolean;
  broadcast: boolean;
  unreadZero: boolean;
  goneFromUiState: boolean;
  browserWindowGone: boolean;
  sessionParked: boolean;
  questionReleased: boolean;
  attentionIdle: boolean;
  retired: boolean;
  evidenceAnnounced: boolean;
  topicProcessesStopped: boolean;
  chatProcessStopped: boolean;
  checkpointsDropped: boolean;
}

const EVERY_EFFECT: Effects = {
  archived: true, broadcast: true, unreadZero: true, goneFromUiState: true, browserWindowGone: true,
  sessionParked: true, questionReleased: true, attentionIdle: true, retired: true, evidenceAnnounced: true,
  topicProcessesStopped: true, chatProcessStopped: true, checkpointsDropped: true,
};

let ctx: AppContext;
let topicsRouter: RouteHandler;
let reap: (attempt: never) => Promise<void>;
const frames: Array<{ type: string; topic?: { id: string } }> = [];
const stopped = new Set<string>();
const parked = new Set<string>();
const announced = new Set<string>();
const children: ChildProcess[] = [];

beforeAll(async () => {
  setupTestDataDir(join(ROOT, "data"));
  ctx = await createTestAppContext();
  (ctx as { broadcastToAll: (m: never) => void }).broadcastToAll = (m) => { frames.push(m); };
  resetAttentionStore();
  configureAttentionStore({ sendPush: () => {} });
  configureSessionParkingForTracker({
    getSessionByKey: (key) => ({ claudeSessionId: key }),
    noteDormant: (key) => { parked.add(key); return true; },
  });
  onChatArchived(ctx.db, (id) => announced.add(id));
  const { createTopicsRouter } = await import("./topics");
  const { createTasksReap } = await import("./tasks-reap");
  const stopTopicProcesses = (id: string) => { stopped.add(id); };
  topicsRouter = createTopicsRouter(ctx, undefined, undefined, { stopTopicProcesses });
  reap = createTasksReap({
    ctx,
    broadcastToAll: ctx.broadcastToAll,
    // What `boot/tasks-router.ts` wires.
    opts: { stopTopicProcesses, closeAskedTurn: (key: string, why: string) => closeAskedTurn({ ctx, abortRoute: topicsRouter }, key, why) },
  } as never).reapAttemptWorkspace;
});

afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
  configureSessionParkingForTracker({ getSessionByKey: () => null, noteDormant: () => false });
  resetAttentionStore();
  cleanupTestDataDir(ROOT);
  rmSync(ROOT, { recursive: true, force: true });
});

const call = async (method: string, path: string, body: unknown) => {
  const url = new URL(`http://topics.test${path}`);
  const req = new Request(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = (await topicsRouter(req, url, url.pathname, method))!;
  expect(res.status).toBe(200);
};

const ARCHIVE: Record<Road, (id: string, projectPath: string) => Promise<void>> = {
  delete: (id) => call("DELETE", `/api/topics/${id}`, { archived: true }),
  bulk: (_id, projectPath) => call("POST", "/api/topics/bulk-archive", { projectPath, archived: true }),
  reap: (id) => reap({ taskId: "card", topicId: id } as never),
};

const eventually = async (done: () => Promise<boolean> | boolean): Promise<boolean> => {
  const end = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > end) return false;
    await Bun.sleep(25);
  }
  return true;
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitIsolationEnv(process.env), stdio: "pipe" });

/** A chat with something for every step to undo. */
async function prepare(road: Road) {
  const id = `arch-${road}`;
  const sessionKey = `topic:${id}`;
  const projectPath = join(ROOT, "projects", road);
  mkdirSync(projectPath, { recursive: true });
  git(projectPath, "init", "-q");
  writeFileSync(join(projectPath, "file.txt"), "one\n");
  git(projectPath, "add", ".");
  git(projectPath, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
  writeFileSync(join(projectPath, "file.txt"), "two\n");
  await captureTurnCheckpoint(projectPath, sessionKey, "turn", "before");
  expect((await listTurnCheckpoints(projectPath, sessionKey)).length).toBeGreaterThan(0);

  const now = new Date().toISOString();
  ctx.saveSingleTopic({ id, name: id, slug: id, parentId: null, links: [], sessionKey, color: "#aabbcc", icon: "chat", createdAt: now, updatedAt: now, archived: false, projectPath } as unknown as Topic);
  ctx.saveUnreadEntries({ [id]: { lastReadAt: "2026-01-01T00:00:00.000Z", unreadCount: 3 } });
  const state = ctx.db.prepare("INSERT OR REPLACE INTO ui_state (key, value, payload_version, server_seq, updated_at) VALUES (?, ?, 2, 1, datetime('now'))");
  state.run(`chat-state-${road}`, JSON.stringify({ openChatTopicIds: [id] }));
  state.run(`topic-browser:${id}`, "{}");
  turnStarted(sessionKey);
  turnEnded(sessionKey, { turnId: "m1", outcome: "done" });
  expect(getAttention(topicSubject(id)).lit).toBe(true);
  beginAsk(sessionKey);

  let child: ChildProcess | null = null;
  if (process.platform !== "win32") {
    child = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
    children.push(child);
    recordProcesses(sessionKey, [{ pid: child.pid!, started: (await startedOf(child.pid!))!, keep: false }]);
  }
  return { id, sessionKey, projectPath, child };
}

async function effectsOf(road: Road): Promise<Effects> {
  const { id, sessionKey, projectPath, child } = await prepare(road);
  frames.length = 0;
  await ARCHIVE[road](id, projectPath);
  const count = (sql: string, ...args: string[]) => (ctx.db.query(sql).get(...args) as { c: number }).c;
  return {
    archived: ctx.getTopicById(id)?.archived === true,
    broadcast: frames.some((f) => f.type === "topic:archived" && f.topic?.id === id),
    unreadZero: ctx.loadUnread()[id]?.unreadCount === 0,
    goneFromUiState: !(ctx.db.query("SELECT value FROM ui_state WHERE key = ?").get(`chat-state-${road}`) as { value: string }).value.includes(`"openChatTopicIds":["${id}"]`),
    browserWindowGone: count("SELECT COUNT(*) AS c FROM ui_state WHERE key = ?", `topic-browser:${id}`) === 0,
    sessionParked: parked.has(sessionKey),
    questionReleased: await eventually(() => !hasPendingAsk(sessionKey)),
    attentionIdle: getAttention(topicSubject(id)).lit === false,
    retired: count("SELECT COUNT(*) AS c FROM retirements WHERE ref_id = ? AND reason = ?", id, REASON[road]) === 1,
    evidenceAnnounced: announced.has(id),
    topicProcessesStopped: stopped.has(id),
    chatProcessStopped: child ? await eventually(() => child.exitCode !== null || child.signalCode !== null) : true,
    checkpointsDropped: await eventually(async () => (await listTurnCheckpoints(projectPath, sessionKey)).length === 0),
  };
}

describe("every road that archives a chat", () => {
  for (const road of ROADS) {
    test(`${road} does every step of an archive`, async () => {
      const expected: Effects = { ...EVERY_EFFECT };
      for (const skipped of Object.keys(DELIBERATE[road]) as (keyof Effects)[]) expected[skipped] = false;
      expect(await effectsOf(road)).toEqual(expected);
    }, 60_000);
  }
});
